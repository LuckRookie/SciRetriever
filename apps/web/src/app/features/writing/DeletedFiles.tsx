import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { WritingManuscript } from "@sciretriever/contracts";
import {
  Button,
  Disclosure,
  LocalTime,
  useToast,
} from "../../components/index.js";
import { ApiError } from "../../data/api.js";
import { changeFiles, writingKeys } from "../../data/writing.js";
import { errorMessage } from "../../strings.js";
import { NameDialog } from "./NameDialog.js";

interface Restorable {
  readonly file_id: string;
  readonly path: string;
}
/** Brings deleted files back; one whose place is taken is asked a new name for. */
export function useRestoreFiles(manuscriptId: string) {
  const toast = useToast(),
    queries = useQueryClient();
  const [taken, setTaken] = useState<Restorable | null>(null);
  const bringBack = async (file: Restorable, path?: string) => {
    queries.setQueryData(
      writingKeys.manuscript(manuscriptId),
      await changeFiles(manuscriptId, {
        operation: "restore",
        file_id: file.file_id,
        ...(path ? { path } : {}),
      }),
    );
    toast(`已恢复 ${path ?? file.path}`);
  };
  const restore = async (files: readonly Restorable[]) => {
    for (const file of files)
      try {
        await bringBack(file);
      } catch (error) {
        if (error instanceof ApiError && error.code === "writing-path-taken")
          return setTaken(file);
        toast(`${file.path} 没有恢复：${errorMessage(error)}`);
      }
  };
  const dialog = taken ? (
    <NameDialog
      title="换个名字恢复"
      label="文件名"
      hint={`${taken.path} 这个位置已有同名文件。`}
      value={taken.path.replace(/(\.[^./]+)?$/u, "-恢复$1")}
      sameAllowed
      action="恢复"
      onSubmit={(path) => bringBack(taken, path)}
      onClose={() => setTaken(null)}
    />
  ) : null;
  return { restore, dialog };
}

/** 删除的文件, under the files (page specs “删除的文件”). */
export function DeletedFiles({
  files,
  onRestore,
}: {
  files: WritingManuscript["deleted_files"];
  onRestore: (file: Restorable) => Promise<void>;
}) {
  if (!files.length) return null;
  return (
    <div className="writing-files-deleted">
      <Disclosure title={`删除的文件（${files.length}）`}>
        <ul aria-label="删除的文件">
          {files.map((file) => (
            <li key={file.file_id}>
              <span title={file.path}>{file.path}</span>
              <small>
                {file.deleted_by ? `${file.deleted_by} · ` : ""}
                <LocalTime value={file.deleted_at} />
              </small>
              <Button
                variant="text"
                size="inline"
                aria-label={`恢复 ${file.path}`}
                onPress={() => onRestore(file)}
              >
                恢复
              </Button>
            </li>
          ))}
        </ul>
      </Disclosure>
    </div>
  );
}
