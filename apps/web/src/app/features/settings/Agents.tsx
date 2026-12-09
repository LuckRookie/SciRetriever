import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  Button,
  copyToClipboard,
  ErrorNotice,
  ExpandRow,
  FormLine,
  FormNote,
  Icon,
  Row,
  RowForm,
  RowSection,
  Rows,
  Switch,
  TextField,
  useRowSave,
} from "../../components/index.js";
import { ApiError } from "../../data/api.js";
import {
  agentHandover,
  agentKeyFailure,
  createAgentKey,
  listAgentKeys,
  revokeAgentKey,
  type AgentKey,
} from "../../data/accounts.js";
import { useApi } from "../../data/query.js";
import {
  readSharedViewSettings,
  writeSharedViewSettings,
} from "../../data/shared-view.js";
import { usePresenceList } from "../../motion/templates.js";
import { errorMessage, localTime, shortTime } from "../../strings.js";

const keysKey = ["account", "agent-keys"] as const;
const failureText = (error: unknown) =>
  (error instanceof ApiError && agentKeyFailure(error.code)) ||
  errorMessage(error);

/**
 * “＋ 新建钥匙”, opened in place: a name and 新建; then, in the same place,
 * the paragraph with the key in it, shown this once, to hand over whole.
 */
function NewKey({ onClose }: { onClose: () => void }) {
  const api = useApi(),
    queries = useQueryClient();
  const [name, setName] = useState(""),
    [handover, setHandover] = useState(""),
    [copied, setCopied] = useState<"" | "done" | "failed">("");
  const create = useMutation({
    mutationFn: () => createAgentKey(api, name.trim()),
    onSuccess: (created) => {
      void queries.invalidateQueries({ queryKey: keysKey });
      setHandover(agentHandover(window.location.origin, created.key));
      setName("");
    },
  });
  if (handover)
    return (
      <RowForm
        label="交给 Agent 的内容"
        end={
          <Button
            variant="primary"
            onPress={() => {
              setHandover("");
              setCopied("");
              onClose();
            }}
          >
            我已交给 Agent
          </Button>
        }
      >
        <FormNote>把下面这段话整段交给你的 Agent，钥匙只显示这一次。</FormNote>
        <div className="settings-key-handover">
          <p className="settings-key-handover-text">{handover}</p>
          <Button
            size="compact"
            icon={<Icon name="copy" />}
            onPress={async () => {
              try {
                await copyToClipboard(handover);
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
          <FormNote tone="problem" role="alert">
            浏览器未允许复制，请选中这段话后复制。
          </FormNote>
        ) : null}
      </RowForm>
    );
  return (
    <RowForm
      label="新建钥匙"
      end={
        <Button
          variant="primary"
          isPending={create.isPending}
          disabledReason={name.trim() ? undefined : "填写钥匙的名字"}
          onPress={() => create.mutate()}
        >
          新建
        </Button>
      }
    >
      <FormLine label="名字">
        <TextField
          label="名字"
          autoComplete="off"
          placeholder="例如“我的 Claude”"
          value={name}
          onChange={setName}
        />
      </FormLine>
      {create.isError ? (
        <FormNote tone="problem" role="alert">
          {failureText(create.error)}
        </FormNote>
      ) : null}
    </RowForm>
  );
}

const used = (key: AgentKey) =>
  key.lastUsedAt ? `最近使用 ${shortTime(key.lastUsedAt)}` : "未用过";

/**
 * Agent 钥匙 (page specs “设置 → Agent 接入”; technical 10, 9): the keys this
 * account made, one row each, opening to 吊销; an administrator's key file
 * is a row of its own that is not revoked here.
 */
function AgentKeys() {
  const api = useApi(),
    queries = useQueryClient();
  const [open, setOpen] = useState<string | null>(null);
  const keys = useQuery({
    queryKey: keysKey,
    queryFn: ({ signal }) => listAgentKeys(api, signal),
  });
  const revoke = useMutation({
    mutationFn: (id: string) => revokeAgentKey(api, id),
    onSettled: () => void queries.invalidateQueries({ queryKey: keysKey }),
  });
  const rows = usePresenceList(
    keys.data ?? [],
    (key) => key.id ?? `file:${key.kind}`,
  );
  return (
    <RowSection title="Agent 钥匙">
      {keys.isError ? (
        <ErrorNotice
          message={errorMessage(keys.error)}
          onRetry={() => void keys.refetch()}
        />
      ) : keys.isPending ? (
        <p role="status" className="settings-quiet">
          正在读取钥匙…
        </p>
      ) : (
        <Rows label="Agent 钥匙">
          {rows.map(({ key: id, item: key, state }) =>
            key.kind === "key-file" || !key.revocable || !key.id ? (
              <Row
                key={id}
                presence={state}
                item={`key:${key.name}`}
                name={key.kind === "key-file" ? "原 Web 密钥" : key.name}
              >
                {key.kind === "key-file" ? "在服务器的密钥文件中" : used(key)}
              </Row>
            ) : (
              <ExpandRow
                key={id}
                presence={state}
                item={`key:${key.name}`}
                name={key.name}
                open={open === key.id}
                onOpenChange={(value) => setOpen(value ? key.id! : null)}
                body={
                  <RowForm
                    label={`钥匙：${key.name}`}
                    start={
                      <Button
                        variant="text"
                        className="ui-button-danger"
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
                    }
                  >
                    {revoke.isError && revoke.variables === key.id ? (
                      <FormNote tone="problem" role="alert">
                        {failureText(revoke.error)}
                      </FormNote>
                    ) : null}
                  </RowForm>
                }
              >
                <span
                  title={key.createdAt ? localTime(key.createdAt) : undefined}
                >
                  {key.createdAt ? `创建于 ${shortTime(key.createdAt)}` : null}
                </span>
                <span className="settings-quiet">{used(key)}</span>
              </ExpandRow>
            ),
          )}
          <ExpandRow
            add
            name="新建钥匙"
            open={open === "new"}
            onOpenChange={(value) => setOpen(value ? "new" : null)}
            body={<NewKey onClose={() => setOpen(null)} />}
          />
        </Rows>
      )}
    </RowSection>
  );
}

/**
 * 共同视野 (page specs “设置 → Agent 接入”; product interface 4.6): one
 * switch, on by default, saved as it flips; and when an Agent last read
 * what this page shows.
 */
function SharedViewSetting() {
  const api = useApi(),
    queries = useQueryClient();
  const key = ["shared-view", "settings"];
  const settings = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => readSharedViewSettings(api, signal),
  });
  const save = useRowSave();
  const [pending, setPending] = useState<boolean | undefined>(undefined);
  const value = settings.data;
  const on = pending ?? value?.enabled ?? true;
  const read = value?.last_read_at;
  return (
    <RowSection title="共同视野">
      <Rows className="settings-shared-view">
        <Row
          name="让 Agent 看到当前页面"
          save={save.state}
          error={
            save.error || (settings.isError ? errorMessage(settings.error) : "")
          }
        >
          <Switch
            aria-label="让 Agent 看到当前页面"
            isSelected={on}
            isDisabled={!value}
            onChange={(next) => {
              setPending(next);
              void save
                .run(async () =>
                  queries.setQueryData(
                    key,
                    await writeSharedViewSettings(api, next),
                  ),
                )
                .then(() => setPending(undefined));
            }}
          />
        </Row>
        <Row name="读取记录">
          {read ? (
            <span title={localTime(read)}>最近 {shortTime(read)}</span>
          ) : value ? (
            "尚无"
          ) : null}
        </Row>
      </Rows>
    </RowSection>
  );
}

/**
 * “设置 → Agent 接入” (page specs; ADR 0077): on a service with accounts,
 * this account's Agent 钥匙; then 共同视野. A single-library service
 * connects an Agent through the README's sentence and the key file the
 * library writes at startup; the extension's package is on “找文献 → 网页”.
 */
export function AgentAccess({ accounts = false }: { accounts?: boolean }) {
  return (
    <>
      {accounts ? <AgentKeys /> : null}
      <SharedViewSetting />
    </>
  );
}
