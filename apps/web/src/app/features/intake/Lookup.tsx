import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button, TextArea } from "../../components/index.js";
import { LookupFailureNotice } from "./LookupFailureNotice.js";
import { useApi } from "../../data/query.js";
import { navigate } from "../../data/url.js";
import { useShell } from "../../shell/context.js";
import { ChooseFolderDialog, folderTrail } from "../library/FolderChoice.js";
import { useFolders } from "../library/Folders.js";
import {
  LOOKUP_LINE_LIMIT,
  lookupLineCount,
  submitLookup,
} from "../../data/intake-lookup.js";

const EXAMPLE = [
  "10.1000/example.2024.001",
  "https://arxiv.org/abs/2401.01234",
  "Machine learning in chemical synthesis: a review",
].join("\n");
const TOO_MANY = `一次最多 ${LOOKUP_LINE_LIMIT} 行，请分批`;

/**
 * “指定文献” (page specs “添加文献”): papers named one a line, by DOI, address
 * or full title. Looking them up forms a batch and opens its page, where the
 * lines are recognized and then taken in by the service (ADR 0079). A
 * folder chosen here (none by default, not kept when the page is left)
 * gets every paper taken in.
 */
export function Lookup() {
  const api = useApi(),
    queries = useQueryClient();
  const shell = useShell(),
    handed = shell.lookupText;
  // A reference handed from the reader (reading-experience 3.5), to check.
  const [text, setText] = useState(handed ?? "");
  useEffect(() => {
    if (handed === null) return;
    // Taken once: coming back to this tab later starts empty again.
    shell.takeLookupText();
    setText(handed);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handed]);
  const lines = lookupLineCount(text),
    over = lines > LOOKUP_LINE_LIMIT;
  const [folder, setFolder] = useState<string | null>(null),
    [choosing, setChoosing] = useState(false);
  const items = useFolders().data?.items ?? [];
  const submit = useMutation({
    mutationFn: (value: string) =>
      submitLookup(api, value, folder ? [folder] : []),
    onSuccess: (id) => {
      void queries.invalidateQueries({
        queryKey: ["library", "intake-batches"],
      });
      navigate({ session: id });
    },
  });
  return (
    <div className="intake-lookup">
      <TextArea
        label="每行一篇：DOI、文献的网址，或完整的标题。"
        width="full"
        rows={6}
        value={text}
        onChange={(value) => {
          setText(value);
          if (submit.isError) submit.reset();
        }}
        placeholder={EXAMPLE}
      />
      <div className="intake-lookup-foot">
        <span
          className="intake-lookup-count"
          data-over={over || undefined}
          role={over ? "alert" : undefined}
        >
          {over ? TOO_MANY : `${lines.toLocaleString()} 行`}
        </span>
        <span className="intake-lookup-actions">
          <Button
            isDisabled={submit.isPending}
            onPress={() => setChoosing(true)}
          >
            <span className="intake-lookup-prefix">文件夹：</span>
            {folder ? (folderTrail(items, folder) ?? "文件夹") : "不放入文件夹"}
          </Button>
          <Button
            variant="primary"
            isPending={submit.isPending}
            disabledReason={
              !lines ? "请在上方输入要查找的文献" : over ? TOO_MANY : undefined
            }
            onPress={() => submit.mutate(text)}
          >
            查找文献
          </Button>
        </span>
      </div>
      {choosing ? (
        <ChooseFolderDialog
          current={folder}
          none="不放入文件夹"
          onChoose={setFolder}
          onClose={() => setChoosing(false)}
        />
      ) : null}
      {submit.isError ? <LookupFailureNotice error={submit.error} /> : null}
    </div>
  );
}
