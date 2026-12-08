import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  Button,
  copyToClipboard,
  Definition,
  Definitions,
  ErrorNotice,
  Icon,
  LocalTime,
  Section,
  TextField,
} from "../../components/index.js";
import { ApiError } from "../../data/api.js";
import {
  agentHandover,
  agentKeyFailure,
  createAgentKey,
  listAgentKeys,
  revokeAgentKey,
} from "../../data/accounts.js";
import { useApi } from "../../data/query.js";
import { errorMessage } from "../../strings.js";

const keysKey = ["account", "agent-keys"] as const;
const failureText = (error: unknown) =>
  (error instanceof ApiError && agentKeyFailure(error.code)) ||
  errorMessage(error);

/** 新建钥匙: a name, then 新建; it opens above the table. */
function NewKey({
  onCreated,
  onClose,
}: {
  onCreated: (handover: string) => void;
  onClose: () => void;
}) {
  const api = useApi(),
    queries = useQueryClient();
  const [name, setName] = useState("");
  const create = useMutation({
    mutationFn: () => createAgentKey(api, name.trim()),
    onSuccess: (created) => {
      void queries.invalidateQueries({ queryKey: keysKey });
      onCreated(agentHandover(window.location.origin, created.key));
    },
  });
  return (
    <div className="settings-key-new" role="group" aria-label="新建钥匙">
      <Definitions>
        <Definition term="名字" description="例如“我的 Claude”。">
          <TextField
            label="名字"
            autoComplete="off"
            value={name}
            onChange={setName}
          />
        </Definition>
      </Definitions>
      {create.isError ? (
        <ErrorNotice message={failureText(create.error)} />
      ) : null}
      <div className="settings-account-actions">
        <Button variant="text" onPress={onClose}>
          取消
        </Button>
        <Button
          variant="primary"
          isPending={create.isPending}
          disabledReason={name.trim() ? undefined : "填写钥匙的名字"}
          onPress={() => create.mutate()}
        >
          新建
        </Button>
      </div>
    </div>
  );
}

/**
 * Shown this once, in the place of 新建钥匙: the paragraph with the key in
 * it, to hand over whole. Closed, or the page left, the key is gone.
 */
function Handover({ text, onClose }: { text: string; onClose: () => void }) {
  const [copied, setCopied] = useState<"" | "done" | "failed">("");
  return (
    <div
      className="settings-key-handover"
      role="group"
      aria-label="交给 Agent 的内容"
    >
      <p className="settings-key-handover-lead">
        把下面这段话整段交给你的 Agent，钥匙只显示这一次。
      </p>
      <div className="settings-key-handover-body">
        <p className="settings-key-handover-text">{text}</p>
        <Button
          size="compact"
          icon={<Icon name="copy" />}
          onPress={async () => {
            try {
              await copyToClipboard(text);
              setCopied("done");
            } catch {
              setCopied("failed");
            }
          }}
        >
          {copied === "done" ? "已复制" : "复制"}
        </Button>
      </div>
      {copied === "failed" ? (
        <ErrorNotice message="浏览器未允许复制，请选中这段话后复制。" />
      ) : null}
      <div className="settings-account-actions">
        <Button variant="primary" onPress={onClose}>
          我已交给 Agent
        </Button>
      </div>
    </div>
  );
}

/**
 * Agent 钥匙 (page specs “设置 → Agent 与扩展”; technical 10, 9): on a
 * service with accounts, the keys this account made, one row each, and the
 * administrator's key file, which is not revoked here.
 */
export function AgentKeys() {
  const api = useApi(),
    queries = useQueryClient();
  const [open, setOpen] = useState<"" | "new" | "handover">(""),
    [handover, setHandover] = useState("");
  const keys = useQuery({
    queryKey: keysKey,
    queryFn: ({ signal }) => listAgentKeys(api, signal),
  });
  const revoke = useMutation({
    mutationFn: (id: string) => revokeAgentKey(api, id),
    onSettled: () => void queries.invalidateQueries({ queryKey: keysKey }),
  });
  return (
    <Section
      title="Agent 钥匙"
      action={
        open ? null : <Button onPress={() => setOpen("new")}>新建钥匙</Button>
      }
    >
      {open === "new" ? (
        <NewKey
          onCreated={(text) => {
            setHandover(text);
            setOpen("handover");
          }}
          onClose={() => setOpen("")}
        />
      ) : open === "handover" ? (
        <Handover
          text={handover}
          onClose={() => {
            setHandover("");
            setOpen("");
          }}
        />
      ) : null}
      {keys.isError ? (
        <ErrorNotice
          message={errorMessage(keys.error)}
          onRetry={() => void keys.refetch()}
        />
      ) : keys.isPending ? (
        <p role="status">正在读取钥匙…</p>
      ) : keys.data.length ? (
        <div className="ui-table-wrap">
          <table
            className="ui-data-table settings-keys"
            aria-label="Agent 钥匙"
          >
            <thead>
              <tr>
                <th scope="col">名字</th>
                <th scope="col">创建时间</th>
                <th scope="col">最近使用</th>
                <th scope="col">操作</th>
              </tr>
            </thead>
            <tbody>
              {keys.data.map((key) => (
                <tr key={key.id ?? key.kind} data-key={key.name}>
                  <td className="settings-key-name">{key.name}</td>
                  <td>
                    {key.createdAt ? <LocalTime value={key.createdAt} /> : "—"}
                  </td>
                  <td>
                    {key.kind === "key-file" ? (
                      "在服务器的密钥文件里"
                    ) : key.lastUsedAt ? (
                      <LocalTime value={key.lastUsedAt} />
                    ) : (
                      "未用过"
                    )}
                  </td>
                  <td className="settings-account-ops">
                    {key.revocable && key.id ? (
                      <Button
                        variant="text"
                        size="compact"
                        aria-label={`吊销：${key.name}`}
                        isPending={
                          revoke.isPending && revoke.variables === key.id
                        }
                        confirm={{
                          title: `吊销「${key.name}」？`,
                          description: "吊销后用这把钥匙的 Agent 立即断开。",
                          confirmLabel: "吊销",
                        }}
                        onPress={() => revoke.mutate(key.id!)}
                      >
                        吊销
                      </Button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="ui-description">尚无钥匙。</p>
      )}
      {revoke.isError ? (
        <ErrorNotice message={failureText(revoke.error)} />
      ) : null}
    </Section>
  );
}
