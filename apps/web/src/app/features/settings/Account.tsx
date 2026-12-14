import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useState } from "react";
import {
  Button,
  ErrorNotice,
  ExpandRow,
  FormLine,
  FormNote,
  Row,
  RowForm,
  RowSection,
  Rows,
  TextField,
  useRowSave,
} from "../../components/index.js";
import { ApiError } from "../../data/api.js";
import {
  renameAccount,
  setOwnDisplayName,
} from "../../data/account-changes.js";
import {
  accountFailure,
  accountUsage,
  auditText,
  changePassword,
  listAudit,
  QUOTA_LABELS,
  type Account,
  type AccountRole,
  type CategoryUsage,
  type QuotaCategory,
} from "../../data/accounts.js";
import { PASSWORD_RULE, passwordFailure } from "../../data/auth.js";
import {
  browserName,
  readBrowserSessions,
  signOutBrowser,
} from "../../data/browser-sessions.js";
import { useApi } from "../../data/query.js";
import { usePresenceList } from "../../motion/templates.js";
import { errorMessage, localTime, shortTime } from "../../strings.js";

export const ROLES: Readonly<Record<AccountRole, string>> = {
  admin: "管理员",
  member: "成员",
};
export const accountsKey = ["accounts"] as const;
export const usageKey = ["account", "usage"] as const;
export const failureText = (error: unknown, fallback = "") =>
  (error instanceof ApiError &&
    (accountFailure(error.code) || passwordFailure(error.code))) ||
  fallback ||
  errorMessage(error);

/** An amount of Agents use: tokens, in 万 once they are many. */
export function amount(value: number): string {
  if (value < 10_000) return value.toLocaleString();
  const tenThousands = value / 10_000;
  return `${Number.isInteger(tenThousands) ? tenThousands : tenThousands.toFixed(1)} 万`;
}
/** “150 / 180”, “31 / 50 页”, or “已用 n，不限”. */
export function usageFigures(row: CategoryUsage): string {
  const unit = row.category === "parsing" ? " 页" : "";
  const used =
    row.category === "parsing" ? row.used.toLocaleString() : amount(row.used);
  if (row.limit === null) return `已用 ${used}${unit}，不限`;
  const limit =
    row.category === "parsing" ? row.limit.toLocaleString() : amount(row.limit);
  return `${used} / ${limit}${unit}`;
}

/** A new password and the same again, two lines of a row's editor. */
export function NewPasswordLines({
  value,
  again,
  onValue,
  onAgain,
  label = "新密码",
}: {
  value: string;
  again: string;
  onValue: (value: string) => void;
  onAgain: (value: string) => void;
  label?: string;
}) {
  return (
    <>
      <FormLine label={label}>
        <TextField
          label={label}
          type="password"
          autoComplete="new-password"
          placeholder={PASSWORD_RULE}
          value={value}
          onChange={onValue}
        />
      </FormLine>
      <FormLine label="再输一次">
        <TextField
          label="再输一次"
          type="password"
          autoComplete="new-password"
          value={again}
          onChange={onAgain}
          {...(again && value !== again
            ? { errorMessage: "两次输入的密码不一致。" }
            : {})}
        />
      </FormLine>
    </>
  );
}

type Name = "用户名" | "显示名";
type Save = (next: string) => Promise<unknown>;

/**
 * A name in 我的账号 (page specs “设置 → 账号”): read only without `save`;
 * with it, the row opens a field and 保存.
 */
function NameRow({
  name,
  value,
  save,
}: {
  name: Name;
  value: string;
  save?: Save | undefined;
}) {
  return save ? (
    <EditableName name={name} value={value} save={save} />
  ) : (
    <Row name={name}>
      <strong>{value}</strong>
    </Row>
  );
}

/**
 * Saved, the row closes and “已保存” shows beside the new name for a
 * moment; refused, the reason is under the field.
 */
function EditableName({
  name,
  value,
  save,
}: {
  name: Name;
  value: string;
  save: Save;
}) {
  const queries = useQueryClient();
  const row = useRowSave();
  const [open, setOpen] = useState(false),
    [draft, setDraft] = useState(value);
  const change = useMutation({
    mutationFn: save,
    // The row closes on the name read again, not the old one.
    onSuccess: () =>
      Promise.all([
        queries.invalidateQueries({ queryKey: ["account"] }),
        queries.invalidateQueries({ queryKey: accountsKey }),
      ]),
  });
  const next = draft.trim();
  return (
    <ExpandRow
      name={name}
      save={row.state}
      open={open}
      onOpenChange={(opened) => {
        setOpen(opened);
        setDraft(value);
        change.reset();
      }}
      body={
        <RowForm
          label={`修改${name}`}
          end={
            <Button
              variant="primary"
              isPending={change.isPending}
              disabledReason={next && next !== value ? undefined : "尚无改动"}
              onPress={() =>
                void row
                  .run(() => change.mutateAsync(next))
                  .then((ok) => ok && setOpen(false))
              }
            >
              保存
            </Button>
          }
        >
          <FormLine label={name}>
            <TextField
              label={name}
              autoComplete="off"
              value={draft}
              onChange={(text) => {
                setDraft(text);
                change.reset();
              }}
              {...(change.isError
                ? { errorMessage: failureText(change.error) }
                : {})}
            />
          </FormLine>
        </RowForm>
      }
    >
      <strong>{value}</strong>
    </ExpandRow>
  );
}

/**
 * 我的账号: who this is; the names open their change in place, the user
 * name only for an administrator; 密码 opens its change in place. Once changed it
 * says so, and that the other devices sign in again.
 */
function MyAccount({ me }: { me: Account }) {
  const api = useApi();
  const [open, setOpen] = useState(false),
    [current, setCurrent] = useState(""),
    [next, setNext] = useState(""),
    [again, setAgain] = useState(""),
    [changedAt, setChangedAt] = useState<Date | null>(null);
  const change = useMutation({
    mutationFn: () => changePassword(api, current, next),
    onSuccess: () => {
      setCurrent("");
      setNext("");
      setAgain("");
      setChangedAt(new Date());
    },
  });
  const ready = !!current && !!next && next === again;
  return (
    <RowSection title="我的账号">
      <Rows>
        <NameRow
          name="用户名"
          value={me.username}
          save={
            me.role === "admin"
              ? (username) => renameAccount(api, me.id, { username })
              : undefined
          }
        />
        <NameRow
          name="显示名"
          value={me.displayName || me.username}
          save={(name) => setOwnDisplayName(api, name)}
        />
        <Row name="身份">{ROLES[me.role]}</Row>
        <ExpandRow
          name="密码"
          open={open}
          onOpenChange={(value) => {
            setOpen(value);
            if (!value) {
              setCurrent("");
              setNext("");
              setAgain("");
              change.reset();
            }
          }}
          body={
            <RowForm
              label="修改密码"
              end={
                <Button
                  variant="primary"
                  isPending={change.isPending}
                  disabledReason={
                    ready ? undefined : "填写当前密码，并输入两次相同的新密码"
                  }
                  onPress={() => change.mutate()}
                >
                  修改密码
                </Button>
              }
            >
              <FormLine label="当前密码">
                <TextField
                  label="当前密码"
                  type="password"
                  autoComplete="current-password"
                  value={current}
                  onChange={(value) => {
                    setCurrent(value);
                    setChangedAt(null);
                  }}
                />
              </FormLine>
              <NewPasswordLines
                value={next}
                again={again}
                onValue={setNext}
                onAgain={setAgain}
              />
              {changedAt ? (
                <FormNote tone="done" role="status">
                  已修改，其他设备需要重新登录。
                </FormNote>
              ) : null}
              {change.isError ? (
                <FormNote tone="problem" role="alert">
                  {failureText(change.error)}
                </FormNote>
              ) : null}
            </RowForm>
          }
        >
          {changedAt ? `已修改于 ${shortTime(changedAt)}` : "已设置"}
        </ExpandRow>
      </Rows>
    </RowSection>
  );
}

/**
 * 本月用量 (page specs “设置 → 账号”; technical 10, 11.5): Agents and
 * 文件解析, a bar and the figures; a kind running wholly on one's own
 * service is not counted.
 */
function MonthlyUsage() {
  const api = useApi();
  const usage = useQuery({
    queryKey: usageKey,
    queryFn: ({ signal }) => accountUsage(api, signal),
  });
  const month = usage.data?.month
    ? `${Number(usage.data.month.slice(5, 7))} 月 · 每月 1 日重置`
    : "每月 1 日重置";
  return (
    <RowSection title="本月用量" aside={month}>
      {usage.isError ? (
        <ErrorNotice
          message={errorMessage(usage.error)}
          onRetry={() => void usage.refetch()}
        />
      ) : (
        <Rows>
          {(["agents", "parsing"] as QuotaCategory[]).map((category) => {
            const row = usage.data?.categories.find(
              (item) => item.category === category,
            );
            return (
              <Row key={category} name={QUOTA_LABELS[category]}>
                {usage.isPending ? (
                  <span role="status">正在读取…</span>
                ) : usage.data?.own[category] ? (
                  <span className="settings-usage-own">
                    使用你自己的服务，不计额度
                  </span>
                ) : row ? (
                  <span
                    className="settings-usage"
                    data-category={category}
                    data-warning={row.warning || undefined}
                    data-exhausted={row.exhausted || undefined}
                  >
                    {row.limit === null ? null : (
                      <span className="settings-usage-track" aria-hidden="true">
                        <i
                          className="ui-tone-fill"
                          {...(row.exhausted ? { "data-tone": "problem" } : {})}
                          style={{
                            width: `${row.limit === 0 ? 100 : Math.min(100, (row.used / row.limit) * 100)}%`,
                          }}
                        />
                      </span>
                    )}
                    <span className="settings-usage-figures">
                      {usageFigures(row)}
                      {row.exhausted ? " · 已用完" : null}
                    </span>
                  </span>
                ) : (
                  "—"
                )}
              </Row>
            );
          })}
        </Rows>
      )}
    </RowSection>
  );
}

const sessionsKey = ["auth-sessions"] as const;
/**
 * 登录的设备: each signed-in browser a row, the current one marked; the
 * others each have 退出. Below, 退出其他设备 (asked once) and 退出登录.
 */
function Devices() {
  const api = useApi(),
    queries = useQueryClient();
  const sessions = useQuery({
    queryKey: sessionsKey,
    queryFn: ({ signal }) => readBrowserSessions(api, signal),
  });
  const signOut = useMutation({
    mutationFn: (id: string) => signOutBrowser(api, id),
    onSettled: () => void queries.invalidateQueries({ queryKey: sessionsKey }),
  });
  const others = (sessions.data ?? []).filter((session) => !session.current);
  const everyOther = useMutation({
    mutationFn: async () => {
      for (const session of others) await signOutBrowser(api, session.id);
    },
    onSettled: () => void queries.invalidateQueries({ queryKey: sessionsKey }),
  });
  const logout = useMutation({ mutationFn: () => api.logout() });
  const failure = signOut.error ?? everyOther.error ?? logout.error;
  const rows = usePresenceList(sessions.data ?? [], (session) => session.id);
  return (
    <RowSection title="登录的设备" label="登录的设备">
      {sessions.isError ? (
        <ErrorNotice
          message={errorMessage(sessions.error)}
          onRetry={() => void sessions.refetch()}
        />
      ) : (
        <Rows label="已登录的浏览器">
          {rows.map(({ key, item: session, state }) => (
            <Row
              key={key}
              presence={state}
              item="device"
              name={browserName(session)}
            >
              <span
                className="settings-device-used"
                title={localTime(session.last_used_at)}
              >
                最近使用 {shortTime(session.last_used_at)}
              </span>
              {session.current ? (
                <span className="settings-device-current">当前</span>
              ) : (
                <Button
                  variant="text"
                  size="compact"
                  aria-label={`退出：${browserName(session)}`}
                  isPending={
                    signOut.isPending && signOut.variables === session.id
                  }
                  onPress={() => signOut.mutate(session.id)}
                >
                  退出
                </Button>
              )}
            </Row>
          ))}
        </Rows>
      )}
      <div className="ui-row-section-foot">
        {others.length ? (
          <Button
            variant="text"
            isPending={everyOther.isPending}
            confirm={{
              title: "退出其他设备？",
              description:
                "除这台以外，所列设备都需要重新登录；已提交的后台任务继续运行。",
              confirmLabel: "退出其他设备",
            }}
            onPress={() => everyOther.mutate()}
          >
            退出其他设备
          </Button>
        ) : null}
        <Button isPending={logout.isPending} onPress={() => logout.mutate()}>
          退出登录
        </Button>
      </div>
      {failure ? <ErrorNotice message={errorMessage(failure)} /> : null}
    </RowSection>
  );
}

/**
 * 维护记录 (page specs “设置 → 账号”; technical 10, 9.5): what was done to
 * this account, newest first, twenty at a time.
 */
function MaintenanceRecords({ me }: { me: Account }) {
  const api = useApi();
  const records = useInfiniteQuery({
    queryKey: ["account", "audit"],
    queryFn: ({ pageParam, signal }) => listAudit(api, pageParam, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
  });
  const rows = (records.data?.pages ?? []).flatMap((page) => page.items);
  return (
    <RowSection title="维护记录">
      {records.isError && !records.data ? (
        <ErrorNotice
          message={errorMessage(records.error)}
          onRetry={() => void records.refetch()}
        />
      ) : records.isPending ? (
        <p role="status" className="settings-quiet">
          正在读取维护记录…
        </p>
      ) : rows.length ? (
        <Rows label="维护记录" className="settings-audit">
          {rows.map((item) => {
            const { text, raw } = auditText(item, me.username);
            return (
              <Row
                key={item.id}
                plain
                item="audit"
                name={<span {...(raw ? { title: raw } : {})}>{text}</span>}
              >
                <span title={localTime(item.at)}>
                  {shortTime(item.at)}
                  {item.actorName ? ` · ${item.actorName}` : null}
                </span>
              </Row>
            );
          })}
        </Rows>
      ) : (
        <p className="settings-quiet">没有记录</p>
      )}
      {records.hasNextPage ? (
        <div className="ui-row-section-foot">
          <Button
            variant="text"
            isPending={records.isFetchingNextPage}
            onPress={() => void records.fetchNextPage()}
          >
            显示更多
          </Button>
        </div>
      ) : null}
      {records.isError && records.data ? (
        <ErrorNotice message={errorMessage(records.error)} />
      ) : null}
    </RowSection>
  );
}

/**
 * “设置 → 账号” (page specs): 我的账号, 本月用量, 登录的设备 and 维护记录
 * on a service with accounts; a single-library service has only its
 * signed-in devices.
 */
export function AccountSettings({ me }: { me: Account | null }) {
  return (
    <>
      {me ? <MyAccount me={me} /> : null}
      {me ? <MonthlyUsage /> : null}
      <Devices />
      {me ? <MaintenanceRecords me={me} /> : null}
    </>
  );
}
