import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { copyText } from "../../../browser-platform.js";
import {
  Button,
  ErrorNotice,
  ExpandRow,
  FormLine,
  FormNote,
  Icon,
  IconButton,
  RowForm,
  RowSection,
  Rows,
  TextField,
} from "../../components/index.js";
import {
  dataRoot,
  dataRootFailure,
  diskText,
  setDataRoot,
} from "../../data/accounts.js";
import { ApiError } from "../../data/api.js";
import { useApi } from "../../data/query.js";
import { useShell } from "../../shell/context.js";
import { errorMessage } from "../../strings.js";
import { accountsKey } from "./Account.js";

const dataRootKey = [...accountsKey, "data-root"] as const;

/**
 * 新成员的库位置 (page specs “设置 → 成员”; technical 10, 12.3): the data
 * root, one line with 复制, and the room left on its disk; opened, the path
 * and 保存. Libraries already made stay where they are.
 */
export function NewLibraryPlace() {
  const api = useApi(),
    shell = useShell(),
    queries = useQueryClient();
  const root = useQuery({
    queryKey: dataRootKey,
    queryFn: ({ signal }) => dataRoot(api, signal),
  });
  const [open, setOpen] = useState(false),
    [value, setValue] = useState(""),
    [done, setDone] = useState(false);
  const save = useMutation({
    mutationFn: () => setDataRoot(api, value.trim()),
    onSuccess: () => {
      setDone(true);
      void queries.invalidateQueries({ queryKey: dataRootKey });
    },
  });
  const saved = root.data?.path ?? "";
  const refused =
    save.error instanceof ApiError ? dataRootFailure(save.error.code) : "";
  const room =
    root.data && root.data.freeBytes !== null && root.data.totalBytes !== null
      ? `剩余 ${diskText(root.data.freeBytes)} / 共 ${diskText(root.data.totalBytes)}`
      : "";
  return (
    <RowSection title="新成员的库位置">
      {root.isError ? (
        <ErrorNotice
          message={errorMessage(root.error)}
          onRetry={() => void root.refetch()}
        />
      ) : root.isPending ? (
        <p role="status" className="settings-quiet">
          正在读取…
        </p>
      ) : (
        <Rows>
          <ExpandRow
            plain
            item="data-root"
            label="新成员的库位置"
            name={
              saved ? (
                <span className="settings-path">
                  <code title={saved}>
                    <bdi>{saved}</bdi>
                  </code>
                  <IconButton
                    size="inline"
                    variant="text"
                    aria-label="复制新成员的库位置"
                    icon={<Icon name="copy" />}
                    onPress={() =>
                      void copyText(saved).then(() =>
                        shell.notify("新成员的库位置已复制"),
                      )
                    }
                  />
                </span>
              ) : (
                <span className="settings-quiet">未设置</span>
              )
            }
            open={open}
            onOpenChange={(next) => {
              setOpen(next);
              setValue(saved);
              setDone(false);
              save.reset();
            }}
            body={
              <RowForm
                label="新成员的库位置"
                end={
                  <Button
                    variant="primary"
                    isPending={save.isPending}
                    disabledReason={
                      value.trim() && value.trim() !== saved
                        ? undefined
                        : "尚无改动"
                    }
                    onPress={() => {
                      setDone(false);
                      save.mutate();
                    }}
                  >
                    保存
                  </Button>
                }
              >
                <FormLine label="位置">
                  <TextField
                    label="新成员的库位置"
                    width="long"
                    value={value}
                    onChange={(next) => {
                      setValue(next);
                      setDone(false);
                      save.reset();
                    }}
                    description="只影响以后新建的成员，已有的库不搬"
                    {...(refused ? { errorMessage: refused } : {})}
                  />
                </FormLine>
                {done ? (
                  <FormNote tone="done" role="status">
                    已保存。
                  </FormNote>
                ) : null}
                {save.isError && !refused ? (
                  <FormNote tone="problem" role="alert">
                    {errorMessage(save.error)}
                  </FormNote>
                ) : null}
              </RowForm>
            }
          >
            {root.data.supported ? null : (
              <span className="settings-member-problem">不是本机磁盘</span>
            )}
            {room ? <span data-room="">{room}</span> : null}
          </ExpandRow>
        </Rows>
      )}
    </RowSection>
  );
}
