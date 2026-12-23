import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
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
  agentInvitation,
  agentKeyFailure,
  createAgentKey,
  listAgentKeys,
  revokeAgentKey,
  setAgentKeyTier,
  tierFailure,
  TIERS,
  type AgentKey,
  type KeyTier,
} from "../../data/agent-keys.js";
import { useAccount } from "../../data/accounts.js";
import { useApi } from "../../data/query.js";
import {
  readSharedViewSettings,
  writeSharedViewSettings,
} from "../../data/shared-view.js";
import { usePresenceList, type PresenceState } from "../../motion/templates.js";
import { errorMessage, localTime, shortTime } from "../../strings.js";
import { ExtensionSetup } from "./Extension.js";
import { TierChoice } from "./TierChoice.js";

const keysKey = ["account", "agent-keys"] as const;
const failureText = (error: unknown, words = agentKeyFailure) =>
  (error instanceof ApiError && words(error.code)) || errorMessage(error);

const TierName = ({ tier }: { tier: KeyTier | null }) =>
  tier ? <span data-tier={tier}>{TIERS[tier].name}</span> : null;

/** A paragraph to hand an Agent whole, and 复制. */
function Handover({ said }: { said: string }) {
  const [copied, setCopied] = useState<"" | "done" | "failed">("");
  return (
    <>
      <div className="settings-key-handover">
        <p className="settings-key-handover-text">{said}</p>
        <Button
          size="compact"
          icon={<Icon name="copy" />}
          onPress={async () => {
            try {
              await copyToClipboard(said);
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
    </>
  );
}

/**
 * “＋ 连接 Agent”, opened in place: words with no key in them, after which
 * the Agent asks and the person allows it on `/connect/agent`; a key made
 * by hand takes their place when asked for.
 */
function Connect(props: { tiered: boolean; onClose: () => void }) {
  const [manual, setManual] = useState(false);
  return manual ? (
    <NewKey {...props} />
  ) : (
    <RowForm
      label="连接 Agent"
      start={
        <Button variant="text" onPress={() => setManual(true)}>
          改为手动新建钥匙
        </Button>
      }
    >
      <Handover said={agentInvitation(window.location.origin)} />
    </RowForm>
  );
}

/**
 * A key made by hand: a name, its 档位 and 新建; then, in the same place,
 * the paragraph with the key in it, shown this once, to hand over whole.
 */
function NewKey({
  tiered,
  onClose,
}: {
  /** False on a service older than the tiers. */
  tiered: boolean;
  onClose: () => void;
}) {
  const api = useApi(),
    queries = useQueryClient();
  const [name, setName] = useState(""),
    [tier, setTier] = useState<KeyTier>("read"),
    [handover, setHandover] = useState("");
  const create = useMutation({
    mutationFn: () => createAgentKey(api, name.trim(), tier),
    onSuccess: (created) => {
      void queries.invalidateQueries({ queryKey: keysKey });
      setHandover(agentHandover(window.location.origin, created.key));
      setName("");
      setTier("read");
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
              onClose();
            }}
          >
            我已交给 Agent
          </Button>
        }
      >
        <FormNote>把下面这段话整段交给你的 Agent，钥匙只显示这一次。</FormNote>
        <Handover said={handover} />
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
          autoFocus
          placeholder="例如“我的 Claude”"
          value={name}
          onChange={setName}
        />
      </FormLine>
      {tiered ? (
        <FormLine label="档位">
          <TierChoice value={tier} onChange={setTier} />
        </FormLine>
      ) : null}
      {create.isError ? (
        <FormNote tone="problem" role="alert">
          {failureText(create.error)}
        </FormNote>
      ) : null}
    </RowForm>
  );
}

const used = (key: AgentKey, time: typeof shortTime) =>
  key.lastUsedAt ? `最近使用 ${time(key.lastUsedAt)}` : "未用过";

/**
 * One key of the account's, opening to its 档位 and 吊销. A tier chosen is
 * saved at once; refused, the one in effect is back and the row says why.
 */
function KeyRow({
  item,
  id,
  presence,
  open,
  onOpenChange,
}: {
  item: AgentKey;
  id: string;
  presence: PresenceState;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const api = useApi(),
    queries = useQueryClient();
  const save = useRowSave();
  const revoke = useMutation({
    mutationFn: () => revokeAgentKey(api, id),
    onSettled: () => void queries.invalidateQueries({ queryKey: keysKey }),
  });
  const [choice, setChoice] = useState<KeyTier | null>(null);
  const wanted = useRef<KeyTier | null>(null);
  const tier = choice ?? item.tier;
  const choose = (next: KeyTier) => {
    const saving = wanted.current !== null;
    wanted.current = next;
    setChoice(next);
    // Arrow keys pass through a tier on the way to another: the save under
    // way goes on to the last one, so two never race.
    if (saving) return;
    void save
      .run(async () => {
        let sent: KeyTier | null = null;
        while (wanted.current && wanted.current !== sent) {
          const tier: KeyTier = (sent = wanted.current);
          await setAgentKeyTier(api, id, tier).catch((cause: unknown) => {
            throw new Error(failureText(cause, tierFailure), { cause });
          });
          queries.setQueryData<AgentKey[]>(keysKey, (list) =>
            list?.map((key) => (key.id === id ? { ...key, tier } : key)),
          );
        }
      })
      .then(() => {
        wanted.current = null;
        setChoice(null);
        void queries.invalidateQueries({ queryKey: ["account", "audit"] });
      });
  };
  return (
    <ExpandRow
      presence={presence}
      item={`key:${item.name}`}
      name={item.name}
      title={`${item.name}\n${used(item, localTime)}`}
      save={save.state}
      error={save.error}
      open={open}
      onOpenChange={onOpenChange}
      body={
        <RowForm
          label={`钥匙：${item.name}`}
          start={
            <Button
              variant="text"
              className="ui-button-danger"
              aria-label={`吊销：${item.name}`}
              isPending={revoke.isPending}
              confirm={{
                title: `吊销「${item.name}」？`,
                description: "吊销后用这把钥匙的 Agent 立即断开。",
                confirmLabel: "吊销",
              }}
              onPress={() => revoke.mutate()}
            >
              吊销
            </Button>
          }
          end={
            item.createdAt ? (
              <span
                className="settings-key-time"
                title={localTime(item.createdAt)}
              >
                创建于 {shortTime(item.createdAt)}
              </span>
            ) : null
          }
        >
          {tier && item.tierEditable ? (
            <FormLine label="档位">
              <TierChoice value={tier} onChange={choose} />
            </FormLine>
          ) : null}
          {revoke.isError ? (
            <FormNote tone="problem" role="alert">
              {failureText(revoke.error)}
            </FormNote>
          ) : null}
        </RowForm>
      }
    >
      <TierName tier={tier} />
      <span className="settings-key-time">{used(item, shortTime)}</span>
    </ExpandRow>
  );
}

/**
 * Agent 钥匙 (page specs “设置 → Agent 与扩展”; technical 10, 9): the keys this
 * account made, one row each; an administrator's key file is a row of its
 * own that is neither revoked nor given another tier here.
 */
function AgentKeys() {
  const api = useApi();
  const [open, setOpen] = useState<string | null>(null),
    // Each opening of 连接 Agent starts from the words, a quick one too.
    [opening, setOpening] = useState(0);
  const keys = useQuery({
    queryKey: keysKey,
    queryFn: ({ signal }) => listAgentKeys(api, signal),
    // Back from allowing an Agent in another tab, its key is in the list.
    refetchOnWindowFocus: "always",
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
        <Rows label="Agent 钥匙" className="settings-keys">
          {rows.map(({ key: id, item: key, state }) =>
            key.kind === "key-file" || !key.revocable || !key.id ? (
              <Row
                key={id}
                presence={state}
                item={`key:${key.name}`}
                name={key.kind === "key-file" ? "原 Web 密钥" : key.name}
              >
                <TierName tier={key.tier} />
                <span className="settings-key-time">
                  {key.kind === "key-file"
                    ? "在服务器的密钥文件中"
                    : used(key, shortTime)}
                </span>
              </Row>
            ) : (
              <KeyRow
                key={id}
                id={key.id}
                item={key}
                presence={state}
                open={open === key.id}
                onOpenChange={(value) => setOpen(value ? key.id : null)}
              />
            ),
          )}
          <ExpandRow
            add
            name="连接 Agent"
            open={open === "new"}
            onOpenChange={(value) => {
              setOpen(value ? "new" : null);
              if (value) setOpening(opening + 1);
            }}
            body={
              <Connect
                key={opening}
                tiered={keys.data.every((key) => key.tier)}
                onClose={() => setOpen(null)}
              />
            }
          />
        </Rows>
      )}
    </RowSection>
  );
}

/**
 * 共同视野 (page specs “设置 → Agent 与扩展”; product interface 4.6): one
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
 * “设置 → Agent 与扩展” (page specs): on a service with accounts, this
 * account's Agent 钥匙, 连接 Agent at their end; a single library has no
 * keys to list, so the words to connect an Agent stand alone. Then the
 * browser extension and 共同视野.
 */
export function AgentAccess() {
  const me = useAccount().data;
  return (
    <>
      {me ? (
        <AgentKeys />
      ) : me === null ? (
        <RowSection title="连接 Agent">
          <Rows className="settings-connect">
            <Handover said={agentInvitation(window.location.origin)} />
          </Rows>
        </RowSection>
      ) : null}
      <ExtensionSetup />
      <SharedViewSetting />
    </>
  );
}
